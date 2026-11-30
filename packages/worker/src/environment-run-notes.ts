// The messages a Get ready run holds for the AI (SESSION-2): what the person typed with the press, and messages sent while the run goes when the AI is not working just then. They are kept WHOLE, already framed as a
// person's untrusted words (`frameLiveSteer`: who sent it, what it can and cannot do, and the person's text inside a tag that carries a nonce), so nothing here cuts a message and breaks its closing tag. They reach the AI in
// a block of the prompt of their own, OUTSIDE the repository data, and only when an AI attempt really starts: a message never starts the AI on a repository that passes by itself.
import { randomBytes } from "node:crypto";
import { frameLiveSteer } from "./steer-invocation.js";

/** The most messages held at once, and the most bytes they take together. A message that does not fit is dropped whole (never cut), and the person is told. */
export const HELD_MAX_MESSAGES = 5;
export const HELD_MAX_BYTES = 16 * 1024;

export interface RunNotes {
  /** Keeps a framed message for the next AI prompt. `full`: the run already holds as many as it keeps, so this one was dropped whole. */
  hold(framed: string): "held" | "full";
  /** The held messages the next AI prompt carries, once each (an earlier one is already in the model's conversation). */
  take(): string[];
  /** How many held messages no AI prompt carried (at the end of the run: messages no repository needed). */
  unused(): number;
}

/** The notes of a run that starts with the person's typed `note` (framed here), or with none. */
export function createRunNotes(start: { text: string; sender: string } | undefined, nonce: () => string = () => randomBytes(8).toString("hex")): RunNotes {
  const held: string[] = start === undefined ? [] : [frameLiveSteer({ authority: "owner_instruction", sender: start.sender, step: "SETUP", text: start.text }, nonce())];
  return {
    hold(framed) {
      const bytes = held.reduce((sum, entry) => sum + Buffer.byteLength(entry, "utf8"), Buffer.byteLength(framed, "utf8"));
      if (held.length >= HELD_MAX_MESSAGES || bytes > HELD_MAX_BYTES) return "full";
      held.push(framed);
      return "held";
    },
    take: () => held.splice(0, held.length),
    unused: () => held.length,
  };
}
