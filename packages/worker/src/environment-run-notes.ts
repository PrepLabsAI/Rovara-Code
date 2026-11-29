// The messages a Get ready run holds for the AI (SESSION-2): what the person typed with the press, and (later in the same file) messages sent while the run goes. They are kept WHOLE, already framed as a person's untrusted
// words (`frameLiveSteer`: who sent it, what it can and cannot do, and the person's text inside a tag that carries a nonce), so nothing here cuts a message and breaks its closing tag. They reach the AI in a block of the
// prompt of their own, OUTSIDE the repository data, and only when an AI attempt really starts: a message never starts the AI on a repository that passes by itself.
import { randomBytes } from "node:crypto";
import { frameLiveSteer } from "./steer-invocation.js";

export interface RunNotes {
  /** The held messages the next AI prompt carries, once each (an earlier one is already in the model's conversation). */
  take(): string[];
}

/** The notes of a run that starts with the person's typed `note` (framed here), or with none. */
export function createRunNotes(start: { text: string; sender: string } | undefined, nonce: () => string = () => randomBytes(8).toString("hex")): RunNotes {
  const held: string[] = start === undefined ? [] : [frameLiveSteer({ authority: "owner_instruction", sender: start.sender, step: "SETUP", text: start.text }, nonce())];
  return { take: () => held.splice(0, held.length) };
}
