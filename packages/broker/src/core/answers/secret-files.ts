// Files the answer service never opens or cites (lead 4, J1; wiki design review fix 5: "code readers refuse secret-shaped files in code"). A secret-shaped NAME is refused outright, and a file whose
// text holds a private key block is refused even when its name looks harmless. The same refusal covers the code read the model asks for AND the re-read that checks a citation, so a model cannot use
// the check as a way to learn whether a secret file holds some text, and a refusal says the same words as a file that is not there (no oracle for which names exist).
import { redactText, secretShapedSegments } from "@agentx/contracts";
import { isSafeCitedPath } from "../citations/citation-check.js";

const PRIVATE_KEY_BLOCK = /-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?-----/u;

/** Whether the path may not be opened or cited: an unsafe path, a secret-shaped file name, or any folder of the path that is secret-shaped (the one definition is the contracts' `secretShapedSegments`). */
export function secretShapedPath(path: string): boolean {
  if (!isSafeCitedPath(path)) return true;
  return secretShapedSegments(path.split("/"));
}

/** The text with every line redacted on its own, so the lines keep their numbers (a redaction that spans lines would shift them). What the model is shown and what a citation is checked against are the same text. */
export const redactedLines = (text: string): string => text.split(/\r\n|\r|\n/u).map((line) => redactText(line)).join("\n");

/** Whether a file's text holds a private key block. */
export const holdsPrivateKey = (text: string): boolean => PRIVATE_KEY_BLOCK.test(text);
